/** 设置页各分组的表单，由 /admin/settings/* 子路由组合 */
import { type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useForm } from "@tanstack/react-form";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import type { InferResponseType } from "hono/client";
import { DicesIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useMemo, useState } from "react";
import * as v from "valibot";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { localeLabel } from "@/components/language-switcher";
import { QueryError } from "@/components/query-error";
import { chooseLocale } from "@/lib/i18n";
import { getLocale } from "@/paraglide/runtime.js";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { ApiError, api, authStateQuery, unwrap } from "@/lib/api";
import { describeUserAgent, formatDateTime } from "@/lib/format";
import { certificateSettingsQuery, routingPolicyQuery } from "@/lib/nodes";
import { templatesQuery } from "@/lib/users";
import { passkeyErrorMessage } from "@/lib/passkey";
import { type Theme, setTheme, useTheme } from "@/lib/theme";
import { m } from "@/paraglide/messages.js";
import { isValidAdminPath, randomAdminPath } from "../../shared/admin-path.ts";
import { ACME_ENVIRONMENTS, type AcmeEnvironmentName, ZONE_PATTERN } from "../../shared/certificates.ts";
import type { RoutingPolicyInput } from "../../shared/routing-policy.ts";
import { MIN_XRAY_VERSION } from "@airnode/protocol";
import {
  IP_LIMIT_MAX_SECONDS,
  IP_LIMIT_MIN_SECONDS,
  LOCALES,
  type InstanceSettings,
  type IpLimitPolicy,
  XrayVersion,
  isValidTimeZone,
} from "../../shared/settings.ts";

const settingsQuery = queryOptions({
  queryKey: ["admin", "settings"],
  queryFn: () => unwrap(api.admin.settings.$get()),
});
const ipLimitQuery = queryOptions({
  queryKey: ["admin", "settings", "ip-limit"],
  queryFn: () => unwrap(api.admin.settings["ip-limit"].$get()),
});
const adminPathQuery = queryOptions({
  queryKey: ["admin", "settings", "admin-path"],
  queryFn: () => unwrap(api.admin.settings["admin-path"].$get()),
});
const passkeysQuery = queryOptions({
  queryKey: ["admin", "passkeys"],
  queryFn: () => unwrap(api.admin.passkeys.$get()),
});
const sessionsQuery = queryOptions({
  queryKey: ["admin", "sessions"],
  queryFn: () => unwrap(api.admin.sessions.$get()),
});

function SectionSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-5 w-32" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

// ---------------- 实例设置 ----------------

export function InstanceSection() {
  const { data, isPending, isError, refetch } = useQuery(settingsQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) return <SectionSkeleton />;
  return <InstanceForm initial={data} />;
}

function InstanceForm({ initial }: { initial: InstanceSettings }) {
  const queryClient = useQueryClient();
  const timezones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const schema = v.object({
    timezone: v.pipe(v.string(), v.check(isValidTimeZone, m.settings_timezone_invalid())),
    defaultLocale: v.picklist(LOCALES),
    xrayVersion: v.pipe(
      v.string(),
      v.check((s) => v.is(XrayVersion, s), m.settings_xray_version_invalid({ min: MIN_XRAY_VERSION })),
    ),
  });

  const form = useForm({
    defaultValues: initial,
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      try {
        const saved = await unwrap(
          api.admin.settings.$put({ json: { ...value, xrayVersion: value.xrayVersion.trim() } }),
        );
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
          <form.Field name="xrayVersion">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor={field.name}>{m.settings_xray_version()}</FieldLabel>
                  <Input
                    id={field.name}
                    className="w-full font-mono sm:w-72"
                    value={field.state.value}
                    placeholder={MIN_XRAY_VERSION}
                    aria-invalid={invalid}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                  />
                  <FieldDescription>{m.settings_xray_version_description()}</FieldDescription>
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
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

// ---------------- 在线 IP 上限策略 ----------------

export function IpLimitSection() {
  const { data, isPending, isError, refetch } = useQuery(ipLimitQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) return <SectionSkeleton />;
  return <IpLimitForm initial={data} />;
}

function IpLimitForm({ initial }: { initial: IpLimitPolicy }) {
  const queryClient = useQueryClient();
  const secondsField = v.pipe(
    v.string(),
    v.trim(),
    v.check(
      (s) => /^\d+$/.test(s) && Number(s) >= IP_LIMIT_MIN_SECONDS && Number(s) <= IP_LIMIT_MAX_SECONDS,
      m.settings_ip_limit_range_invalid({ min: String(IP_LIMIT_MIN_SECONDS), max: String(IP_LIMIT_MAX_SECONDS) }),
    ),
  );
  const schema = v.object({ graceSeconds: secondsField, cooldownSeconds: secondsField });
  const form = useForm({
    defaultValues: {
      graceSeconds: String(initial.graceSeconds),
      cooldownSeconds: String(initial.cooldownSeconds),
    },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      try {
        const saved = await unwrap(
          api.admin.settings["ip-limit"].$put({
            json: {
              graceSeconds: Number(value.graceSeconds.trim()),
              cooldownSeconds: Number(value.cooldownSeconds.trim()),
            },
          }),
        );
        queryClient.setQueryData(ipLimitQuery.queryKey, saved);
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
        <FieldLegend>{m.settings_ip_limit()}</FieldLegend>
        <FieldGroup>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:max-w-lg">
            <form.Field name="graceSeconds">
              {(field) => {
                const invalid = !field.state.meta.isValid;
                return (
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="ip-limit-grace">{m.settings_ip_limit_grace()}</FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="ip-limit-grace"
                        inputMode="numeric"
                        value={field.state.value}
                        aria-invalid={invalid}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupText>{m.settings_ip_limit_seconds()}</InputGroupText>
                      </InputGroupAddon>
                    </InputGroup>
                    {invalid && <FieldError errors={field.state.meta.errors} />}
                  </Field>
                );
              }}
            </form.Field>
            <form.Field name="cooldownSeconds">
              {(field) => {
                const invalid = !field.state.meta.isValid;
                return (
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="ip-limit-cooldown">{m.settings_ip_limit_cooldown()}</FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="ip-limit-cooldown"
                        inputMode="numeric"
                        value={field.state.value}
                        aria-invalid={invalid}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupText>{m.settings_ip_limit_seconds()}</InputGroupText>
                      </InputGroupAddon>
                    </InputGroup>
                    {invalid && <FieldError errors={field.state.meta.errors} />}
                  </Field>
                );
              }}
            </form.Field>
          </div>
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

// ---------------- 管理路径 ----------------

export function AdminPathSection() {
  const { data, isPending, isError, refetch } = useQuery(adminPathQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) return <SectionSkeleton />;
  return <AdminPathForm initial={data.adminPath} />;
}

function AdminPathForm({ initial }: { initial: string }) {
  const schema = v.object({
    adminPath: v.pipe(v.string(), v.trim(), v.check(isValidAdminPath, m.settings_admin_path_invalid())),
  });
  const form = useForm({
    defaultValues: { adminPath: initial },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      const adminPath = value.adminPath.trim();
      if (adminPath === initial) return;
      try {
        await unwrap(api.admin.settings["admin-path"].$put({ json: { adminPath } }));
        // 页面中的管理路径由 Worker 写入：整页跳转到新地址
        window.location.assign(`${adminPath}/settings/general`);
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
        <FieldLegend>{m.settings_admin_path()}</FieldLegend>
        <FieldGroup>
          <form.Field name="adminPath">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="settings-admin-path">{m.settings_admin_path_label()}</FieldLabel>
                  <InputGroup className="w-full sm:w-96">
                    <InputGroupInput
                      id="settings-admin-path"
                      className="font-mono"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={field.state.value}
                      onBlur={field.handleBlur}
                      onChange={(e) => field.handleChange(e.target.value)}
                      aria-invalid={invalid}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        aria-label={m.settings_admin_path_random()}
                        onClick={() => field.handleChange(randomAdminPath())}
                      >
                        <DicesIcon />
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                  <FieldDescription>{m.settings_admin_path_description()}</FieldDescription>
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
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

// ---------------- 本浏览器界面偏好（语言与主题，修改后立即生效） ----------------

export function PreferencesSection() {
  const theme = useTheme();
  const themeOptions: { value: Theme; label: string }[] = [
    { value: "light", label: m.theme_light() },
    { value: "dark", label: m.theme_dark() },
    { value: "system", label: m.theme_system() },
  ];
  return (
    <FieldSet className="min-w-0">
      <FieldLegend>{m.settings_preferences()}</FieldLegend>
      <FieldDescription>{m.settings_preferences_description()}</FieldDescription>
      <div className="grid grid-cols-1 gap-4 sm:max-w-lg sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="settings-language">{m.settings_language()}</FieldLabel>
          <Select
            items={LOCALES.map((l) => ({ value: l, label: localeLabel(l) }))}
            value={getLocale()}
            onValueChange={(value) => value && chooseLocale(value)}
          >
            <SelectTrigger id="settings-language" className="w-full">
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
        <Field>
          <FieldLabel htmlFor="settings-theme">{m.theme_label()}</FieldLabel>
          <Select items={themeOptions} value={theme} onValueChange={(value) => value && setTheme(value as Theme)}>
            <SelectTrigger id="settings-theme" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {themeOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
    </FieldSet>
  );
}

// ---------------- 证书与 DNS ----------------

type CertificateSettings = InferResponseType<(typeof api.admin.settings)["certificates"]["$get"], 200>;

const ACME_LABELS: Record<AcmeEnvironmentName, () => string> = {
  production: m.settings_acme_production,
  staging: m.settings_acme_staging,
};

function zoneError(code: string): string | null {
  switch (code) {
    case "token_missing":
      return m.settings_token_missing_title();
    case "token_invalid":
      return m.settings_zone_token_invalid();
    case "zone_not_found":
      return m.settings_zone_not_found();
    case "dns_forbidden":
      return m.settings_zone_dns_forbidden();
    default:
      return null;
  }
}

export function CertificateSection() {
  const { data, isPending, isError, refetch } = useQuery(certificateSettingsQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) return <SectionSkeleton />;
  return <CertificateForm initial={data} />;
}

function CertificateForm({ initial }: { initial: CertificateSettings }) {
  const queryClient = useQueryClient();
  const schema = v.object({
    zone: v.pipe(
      v.string(),
      v.trim(),
      v.check((z) => z === "" || ZONE_PATTERN.test(z.toLowerCase()), m.settings_zone_invalid()),
    ),
    acmeEnvironment: v.picklist(ACME_ENVIRONMENTS),
  });
  const form = useForm({
    defaultValues: { zone: initial.zone ?? "", acmeEnvironment: initial.acmeEnvironment },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      const zone = value.zone.trim().toLowerCase();
      try {
        const saved = await unwrap(
          api.admin.settings.certificates.$put({
            json: { zone: zone === "" ? null : zone, acmeEnvironment: value.acmeEnvironment },
          }),
        );
        queryClient.setQueryData(certificateSettingsQuery.queryKey, saved);
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.saved() });
      } catch (error) {
        const message = error instanceof ApiError ? zoneError(error.code) : null;
        if (message) {
          formApi.setFieldMeta("zone", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: [{ message }] },
          }));
          return;
        }
        const unavailable = error instanceof ApiError && error.code === "cloudflare_unavailable";
        toast.add({ type: "error", title: unavailable ? m.settings_zone_unavailable() : m.error_generic() });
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
        <FieldLegend>{m.settings_certificates()}</FieldLegend>
        {!initial.tokenConfigured && (
          <Alert>
            <KeyRoundIcon />
            <AlertTitle>{m.settings_token_missing_title()}</AlertTitle>
            <AlertDescription>{m.settings_token_missing_description()}</AlertDescription>
          </Alert>
        )}
        <FieldGroup>
          <form.Field name="zone">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="settings-zone">{m.settings_zone()}</FieldLabel>
                  <Input
                    id="settings-zone"
                    className="w-full sm:w-72"
                    placeholder="example.com"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={!initial.tokenConfigured && field.state.value === ""}
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  <FieldDescription>{m.settings_zone_description()}</FieldDescription>
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>
          <form.Field name="acmeEnvironment">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="settings-acme">{m.settings_acme_environment()}</FieldLabel>
                <Select
                  items={ACME_ENVIRONMENTS.map((e) => ({ value: e, label: ACME_LABELS[e]() }))}
                  value={field.state.value}
                  onValueChange={(value) => value && field.handleChange(value as AcmeEnvironmentName)}
                >
                  <SelectTrigger id="settings-acme" className="w-full sm:w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ACME_ENVIRONMENTS.map((e) => (
                      <SelectItem key={e} value={e}>
                        {ACME_LABELS[e]()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {field.state.value === "staging" && (
                  <FieldDescription>{m.settings_acme_staging_hint()}</FieldDescription>
                )}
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

export function RoutingPolicySection() {
  const { data, isPending, isError, refetch } = useQuery(routingPolicyQuery);
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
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
          <Switch
            id={`routing-${name}`}
            checked={field.state.value}
            onCheckedChange={(checked) => field.handleChange(checked)}
          />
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

// ---------------- 订阅模板 ----------------

type TemplateRow = InferResponseType<(typeof api.admin)["subscription-templates"]["$get"], 200>[number];
type TemplateFormat = TemplateRow["format"];

const FORMAT_LABELS: Record<TemplateFormat, string> = { mihomo: "mihomo", "sing-box": "sing-box", xray: "Xray JSON" };

function templateError(code: string): string {
  switch (code) {
    case "invalid_yaml":
      return m.template_invalid_yaml();
    case "invalid_json":
      return m.template_invalid_json();
    case "missing_all_placeholder":
      return m.template_missing_all({ placeholder: "{all}" });
    case "proxy_tag_reserved":
      return m.template_proxy_tag_reserved();
    default:
      return m.template_invalid();
  }
}

export function TemplateSection() {
  const { data, isPending, isError, refetch } = useQuery(templatesQuery);
  const [format, setFormat] = useState<TemplateFormat>("mihomo");
  if (isError) return <QueryError onRetry={() => void refetch()} className="rounded-lg border" />;
  if (isPending || !data) return <SectionSkeleton />;
  const row = data.find((t) => t.format === format)!;
  return (
    <FieldSet className="min-w-0">
      <FieldLegend>{m.settings_templates()}</FieldLegend>
      <FieldDescription>{m.template_description({ placeholder: "{all}" })}</FieldDescription>
      <Select
        items={data.map((t) => ({ value: t.format, label: FORMAT_LABELS[t.format] }))}
        value={format}
        onValueChange={(next) => next && setFormat(next as TemplateFormat)}
      >
        <SelectTrigger className="w-full sm:w-72" aria-label={m.template_format()}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {data.map((t) => (
            <SelectItem key={t.format} value={t.format}>
              {FORMAT_LABELS[t.format]}
              {t.override !== null && <Badge variant="secondary">{m.template_custom()}</Badge>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <TemplateForm key={format + (row.override ?? "")} row={row} />
    </FieldSet>
  );
}

function TemplateForm({ row }: { row: TemplateRow }) {
  const queryClient = useQueryClient();
  const restore = useMutation({
    mutationFn: () => unwrap(api.admin["subscription-templates"][":format"].$delete({ param: { format: row.format } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.template_restored() });
      return queryClient.invalidateQueries({ queryKey: templatesQuery.queryKey });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });
  const form = useForm({
    defaultValues: { body: row.override ?? row.builtin },
    validators: {
      onSubmit: v.object({ body: v.pipe(v.string(), v.nonEmpty(m.template_invalid())) }),
    },
    onSubmit: async ({ value, formApi }) => {
      try {
        await unwrap(
          api.admin["subscription-templates"][":format"].$put({ param: { format: row.format }, json: value }),
        );
        toast.add({ type: "success", title: m.saved() });
        await queryClient.invalidateQueries({ queryKey: templatesQuery.queryKey });
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) {
          formApi.setFieldMeta("body", (meta) => ({
            ...meta,
            errorMap: { ...meta.errorMap, onSubmit: [{ message: templateError(error.code) }] },
          }));
          return;
        }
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
      <FieldGroup>
        <form.Field name="body">
          {(field) => {
            const invalid = !field.state.meta.isValid;
            return (
              <Field data-invalid={invalid}>
                <FieldLabel htmlFor="template-body" className="sr-only">
                  {m.settings_templates()}
                </FieldLabel>
                <Textarea
                  id="template-body"
                  rows={16}
                  spellCheck={false}
                  className="max-h-[60svh] font-mono text-xs"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  aria-invalid={invalid}
                />
                {invalid && <FieldError errors={field.state.meta.errors} />}
              </Field>
            );
          }}
        </form.Field>
        <div className="flex flex-wrap gap-2">
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(submitting) => (
              <Button type="submit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.save()}
              </Button>
            )}
          </form.Subscribe>
          {row.override !== null && (
            <ConfirmAction
              trigger={<Button variant="outline">{m.template_restore()}</Button>}
              title={m.template_restore_title()}
              description={m.template_restore_description()}
              confirmLabel={m.template_restore()}
              onConfirm={() => restore.mutateAsync()}
            />
          )}
        </div>
      </FieldGroup>
    </form>
  );
}

// ---------------- Passkey ----------------

type PasskeyRow = InferResponseType<typeof api.admin.passkeys.$get, 200>[number];

export function PasskeySection() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(passkeysQuery);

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
    {
      accessorKey: "createdAt",
      header: m.passkey_created(),
      cell: ({ row }) => formatDateTime(row.original.createdAt),
    },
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
      {isError ? (
        <QueryError onRetry={() => void refetch()} className="rounded-lg border" />
      ) : isPending || !data ? (
        <Skeleton className="h-24 w-full rounded-lg" />
      ) : (
        <DataTable columns={columns} data={data} />
      )}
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

export function SessionSection() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data, isPending, isError, refetch } = useQuery(sessionsQuery);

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
    {
      accessorKey: "createdAt",
      header: m.session_created(),
      cell: ({ row }) => formatDateTime(row.original.createdAt),
    },
    {
      accessorKey: "expiresAt",
      header: m.session_expires(),
      cell: ({ row }) => formatDateTime(row.original.expiresAt),
    },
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
            description={row.original.current ? m.session_revoke_current_description() : m.session_revoke_description()}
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
      {isError ? (
        <QueryError onRetry={() => void refetch()} className="rounded-lg border" />
      ) : isPending || !data ? (
        <Skeleton className="h-24 w-full rounded-lg" />
      ) : (
        <DataTable columns={columns} data={data} />
      )}
    </FieldSet>
  );
}
